import { LABEL } from "../../record.js";
import { CONSUMER_LABEL, DESCRIPTION, last, REPOSITORY, SERVICE_PORT } from "./base.js";
import { envOfMetadata, metadataOf, OS_IMAGE, startupScript } from "./machine.js";
import { engineLabels, googleLabels, hashOf, NETWORK, secretIdOf, SERVICE_TAG, tagOf } from "./names.js";
import { BOOT_DISK_GIB, MACHINES, SHAPES } from "./prices.js";

// The Google Cloud adapter's services: each a Cloud Run service, or a regional managed instance group of Compute Engine
// machines when its size is one of the offer's machine sizes, with its settings (Production's secrets as Secret
// Manager's versions its Deploy pinned), the resources' credentials, its firewall rule and its load balancer; read back
// as the engine's inventory reads them, with the version of each Production secret it runs (`secretRevisions`).

const MACHINE_SIZES = new Set(MACHINES.map((machine) => machine.name));
// The role a caller's account needs on an internal Cloud Run service, whose invoker IAM is on.
const INVOKER = "roles/run.invoker";
// A release's rollout, as the engine's refresh: its id is the release it moves to, read back from the service's image or
// template, and it is rolling from the start, since Cloud Build built the image before it began. So the engine links a
// service's resources while the rollout runs (their credentials are in the release's settings already).
const rolloutOf = (version) => ({ id: `release:${version}`, state: "rolling" });
/** A group's template labels a service's own settings are kept under: the engine's, without its exposure and version. */
function ownLabels(labels) {
  const own = { ...labels };
  delete own["vibe64-exposure"];
  delete own["vibe64-version"];
  return own;
}

function createGoogleServices(g) {
  const {
    call, listAll, orNull, orExisting, project, region, P, networkUrl, subnetUrl, runSubnetFor, compute, run, secrets, ids, kindOf, failed,
    computeDone, ensureCompute, deleteCompute, network, emailOf, account, shareSecret, putSecret, secretsOf, projectRole, shareRegistry, uploadRelease,
    builtImage, declarationOf, deleteBucketKey, linksEnv, putReaches, connectionsOf, frontend, deleteFrontend, internalFrontend,
    internalNameOf, isOwn, notOurs
  } = g;

  /**
   * A service's own settings: plain ones as they are; each of Production's secrets (`secretRefs`) as the version its
   * Deploy read, its secret read by the service's account from then on; and a secret given by value (before
   * Production's secrets were Secret Manager's own) as a new version of a secret of the service's own.
   */
  async function settingsEnv(name, { settings, secrets: values = {}, secretRefs = [] }, labels, email) {
    const env = Object.entries(settings).map(([key, value]) => ({ name: key, value }));
    for (const ref of secretRefs) {
      const id = secretIdOf(labels[LABEL.deployment], ref.name);
      await shareSecret(id, email);
      env.push({ name: ref.name, valueSource: { secretKeyRef: { secret: id, version: String(ref.revision) } } });
    }
    const referenced = new Set(secretRefs.map((ref) => ref.name));
    for (const [key, value] of Object.entries(values)) {
      if (referenced.has(key)) continue;
      const id = `${name}-${key}`;
      env.push({ name: key, valueSource: { secretKeyRef: { secret: id, version: await putSecret(id, value, labels, email) } } });
    }
    return env;
  }

  /** The version of each Production secret of the deployment an environment names: `{ [name]: version }`. */
  function secretRevisionsOf(env, deploymentId) {
    if (!deploymentId) return {};
    return Object.fromEntries((env ?? []).flatMap((entry) => {
      const ref = entry.valueSource?.secretKeyRef;
      return ref && last(ref.secret) === secretIdOf(deploymentId, entry.name) ? [[entry.name, String(ref.version)]] : [];
    }));
  }

  // Every setting of a resource is V64_<RESOURCE>_<FIELD>, and no setting of a service's own starts with V64_.
  const isLink = (entry) => entry.name.startsWith("V64_");


  // --- Services: Cloud Run, or a managed instance group --------------------------------------------------------------

  /**
   * A Cloud Run service's body: its ingress, invoker IAM, count, account, network, image, size, settings and readiness.
   * A public one takes the load balancer's requests unauthenticated (invoker IAM off, as a site's visitors carry no
   * Google identity); an internal one only calls whose identity Cloud Run checks against its invoker role, which the
   * accounts of the services that reach it alone are given (putCallers). Its egress leaves from its deployment's own
   * subnet (`subnet`). The count is the service's own scaling, not its template's, so changing it makes no new revision
   * and replaces no instance.
   */
  function runBody({ labels, exposure, size, instances, image, env, email, healthPath, subnet }) {
    const shape = SHAPES.find((one) => one.name === size);
    return {
      labels,
      ingress: exposure === "public" ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : "INGRESS_TRAFFIC_INTERNAL_ONLY",
      invokerIamDisabled: exposure === "public",
      scaling: { minInstanceCount: instances, maxInstanceCount: instances },
      template: {
        labels,
        serviceAccount: email,
        vpcAccess: { networkInterfaces: [{ network: NETWORK, subnetwork: subnet }], egress: "ALL_TRAFFIC" },
        executionEnvironment: "EXECUTION_ENVIRONMENT_GEN2",
        containers: [{
          image,
          ports: [{ containerPort: SERVICE_PORT }],
          resources: { limits: { cpu: String(shape.vcpus), memory: `${shape.memoryGib}Gi` }, cpuIdle: false },
          env,
          startupProbe: { httpGet: { path: healthPath, port: SERVICE_PORT }, periodSeconds: 10, failureThreshold: 30 }
        }]
      }
    };
  }

  /** A Cloud Run service changed: read, `change` applied to its body, written whole. */
  async function patchRun(id, change) {
    const current = await run("GET", id);
    const body = structuredClone(current);
    for (const field of ["uri", "uid", "generation", "observedGeneration", "terminalCondition", "conditions", "latestReadyRevision", "latestCreatedRevision",
      "traffic", "trafficStatuses", "reconciling", "createTime", "updateTime", "creator", "lastModifier", "urls"]) delete body[field];
    change(body, current);
    await run("PATCH", id, { body });
  }

  /** A group's instance template: its machine, labels, tags, account, disk, network and the image's startup script. */
  async function machineTemplate({ name, size, labels, exposure, version, image, env, email, declaration }) {
    const { env: plain, secrets: secretLines } = metadataOf(env, project);
    const properties = {
      machineType: size,
      labels: { ...labels, "vibe64-exposure": exposure, "vibe64-version": version },
      tags: { items: [tagOf(name), SERVICE_TAG] },
      serviceAccounts: [{ email, scopes: ["https://www.googleapis.com/auth/cloud-platform"] }],
      disks: [{ boot: true, autoDelete: true, initializeParams: { sourceImage: OS_IMAGE, diskSizeGb: String(BOOT_DISK_GIB), diskType: "pd-balanced", labels } }],
      networkInterfaces: [{ network: networkUrl, subnetwork: subnetUrl }],
      metadata: {
        items: [
          { key: "startup-script", value: startupScript({ image, region, port: SERVICE_PORT, reached: declaration.reached, machineFeatures: declaration.machineFeatures }) },
          { key: "vibe64-env", value: plain },
          { key: "vibe64-secrets", value: secretLines },
          { key: "vibe64-release", value: JSON.stringify({ reached: declaration.reached, machineFeatures: declaration.machineFeatures, healthPath: declaration.healthPath }) },
          { key: "google-logging-enabled", value: "true" }
        ]
      }
    };
    const template = `${name}-${hashOf(JSON.stringify(properties), 10)}`;
    const made = await ensureCompute(`regions/${region}/instanceTemplates/${template}`, `regions/${region}/instanceTemplates`, { name: template, description: DESCRIPTION, properties });
    return made.selfLink;
  }

  /** What an instance template says: its properties, environment and the release facts it was made from. */
  function readTemplate(template) {
    const items = Object.fromEntries((template.properties?.metadata?.items ?? []).map((item) => [item.key, item.value]));
    return {
      template,
      env: envOfMetadata({ env: items["vibe64-env"], secrets: items["vibe64-secrets"] }),
      release: JSON.parse(items["vibe64-release"] ?? "{}"),
      image: /docker pull (\S+)/u.exec(items["startup-script"] ?? "")?.[1] ?? null
    };
  }

  /** What a group's current template says. */
  const templateOf = async (group) => readTemplate(await compute("GET", `regions/${region}/instanceTemplates/${last(group.instanceTemplate)}`));
  const templatesOf = () => listAll("compute", `compute/v1/${P}/regions/${region}/instanceTemplates`, "items", {}, { pageSize: "maxResults" });
  const isTemplateOf = (name, template) => new RegExp(`^${name}-[0-9a-f]{10}$`, "u").test(template.name);

  /**
   * A group handed another template: its machines replaced, a few at a time, none taken down first. Its templates
   * before the one it runs now are deleted first; one a machine still uses is kept for the next time.
   */
  async function rollGroup(name, current, template) {
    for (const old of (await templatesOf()).filter((one) => isTemplateOf(name, one) && ![last(current), last(template)].includes(one.name))) {
      try {
        await deleteCompute(`regions/${region}/instanceTemplates/${old.name}`);
      } catch (error) {
        if (error?.code !== "resourceInUseByAnotherResource") throw error;
      }
    }
    await computeDone(await compute("PATCH", `regions/${region}/instanceGroupManagers/${name}`, {
      body: { instanceTemplate: template, versions: [{ instanceTemplate: template }] }
    }));
  }

  /**
   * Refuses a release that changes a group's health path. The group's one health check judges every machine of it, for
   * autohealing and for its load balancer, the machines still serving the release before included: moved to the new
   * path as the group rolled, it failed those (their release answers the old one) before any new machine was ready.
   */
  async function assertHealthPath(name, healthPath) {
    const asked = (await compute("GET", `global/healthChecks/${name}-health`)).httpHealthCheck?.requestPath;
    if (asked === healthPath) return;
    throw failed(`${name}'s Ready when path changes from ${asked} to ${healthPath}. One health check judges its machines, those `
      + "serving now and the new ones alike, so it can't move while they serve: keep "
      + `${asked} in genesis/stack.md, or take the app offline, then deploy to production.`, "service_health_path_changed");
  }

  /** A group's template made again with a change (its machine, image or settings), and the group rolled onto it. */
  async function changeGroup(id, change) {
    const name = last(id);
    const group = await compute("GET", `regions/${region}/instanceGroupManagers/${name}`);
    const { template, env, release, image } = await templateOf(group);
    const labels = { ...template.properties.labels };
    const exposure = labels["vibe64-exposure"];
    const version = labels["vibe64-version"];
    delete labels["vibe64-exposure"];
    delete labels["vibe64-version"];
    const next = change({ size: last(template.properties.machineType), env, image, version, release });
    const made = await machineTemplate({
      name, size: next.size, labels, exposure, version: next.version, image: next.image, env: next.env, email: template.properties.serviceAccounts[0].email,
      declaration: next.release
    });
    await rollGroup(name, group.instanceTemplate, made);
  }

  /** A Cloud Run service as the plan and steps read it, its connections from the project's firewall rules. */
  function runThing(one, firewalls) {
    const name = last(one.name);
    const container = one.template?.containers?.[0] ?? {};
    const limits = container.resources?.limits ?? {};
    const instances = one.scaling?.minInstanceCount ?? 0;
    const exposure = one.ingress === "INGRESS_TRAFFIC_INTERNAL_ONLY" ? "internal" : "public";
    const working = Boolean(one.reconciling) || (one.observedGeneration !== undefined && String(one.observedGeneration) !== String(one.generation));
    const ready = one.terminalCondition?.state === "CONDITION_SUCCEEDED" && one.latestReadyRevision === one.latestCreatedRevision;
    const version = String(container.image ?? "").split(":").pop() || null;
    return {
      id: ids.run(name), name, kind: "service", labels: engineLabels(one.labels),
      size: SHAPES.find((shape) => String(shape.vcpus) === String(limits.cpu) && `${shape.memoryGib}Gi` === limits.memory)?.name ?? `cpu-${limits.cpu}-${limits.memory}`,
      instances, exposure, state: working ? "updating" : ready ? "running" : "failed",
      version,
      refresh: working ? rolloutOf(version) : null,
      healthy: ready && !working ? instances : 0,
      internalName: one.uri ? new URL(one.uri).host : null,
      internalUrl: exposure === "internal" && one.uri ? one.uri : null,
      connections: connectionsOf(name, firewalls),
      secretRevisions: secretRevisionsOf(container.env, one.labels?.[LABEL.deployment]),
      lastError: !working && one.terminalCondition?.state === "CONDITION_FAILED" ? { message: one.terminalCondition.message ?? "Cloud Run gave no reason." } : null
    };
  }

  /** A managed instance group as the plan and steps read it, from its current template and its machines. */
  async function groupThing(group, template, firewalls) {
    const name = group.name;
    const labels = template?.properties?.labels ?? {};
    // A group Vibe64 did not make is named, so a service of the same name waits for it, and read no further.
    if (!labels[LABEL.deployment]) {
      return { id: ids.group(name), name, kind: "service", labels: {}, size: null, instances: group.targetSize, exposure: null, state: "running", refresh: null, healthy: 0, secretRevisions: {} };
    }
    const { managedInstances = [] } = await compute("POST", `regions/${region}/instanceGroupManagers/${name}/listManagedInstances`);
    const errors = managedInstances.flatMap((instance) => instance.lastAttempt?.errors?.errors ?? []);
    const current = managedInstances.filter((instance) => last(instance.version?.instanceTemplate) === last(group.instanceTemplate));
    const working = !group.status?.isStable || group.status?.versionTarget?.isReached === false || current.length < managedInstances.length;
    const healthy = current.filter((instance) => instance.instanceStatus === "RUNNING" && instance.currentAction === "NONE"
      && (instance.instanceHealth ?? []).every((health) => health.detailedHealthState === "HEALTHY")).length;
    // The template's own two labels (its exposure, its release) are the adapter's, not the deployment's.
    const { "vibe64-exposure": exposure = null, "vibe64-version": version = null, ...own } = labels;
    return {
      id: ids.group(name), name, kind: "service", labels: engineLabels(own), size: last(template.properties?.machineType), instances: group.targetSize,
      exposure, state: errors.length > 0 ? "failed" : working ? "updating" : "running", version,
      refresh: working && errors.length === 0 ? rolloutOf(version) : null, healthy,
      internalName: exposure === "internal" ? internalNameOf(name) : null,
      connections: connectionsOf(name, firewalls),
      secretRevisions: secretRevisionsOf(readTemplate(template).env, own[LABEL.deployment]),
      lastError: errors.length > 0 ? { message: `A machine of ${name} did not start: ${errors[0].message}` } : null
    };
  }

  /** Every Cloud Run service and managed instance group of the region, as the plan and steps read them. */
  async function servicesNow() {
    const [services, groups, firewalls] = await Promise.all([
      listAll("run", `v2/${P}/locations/${region}/services`, "services"),
      listAll("compute", `compute/v1/${P}/regions/${region}/instanceGroupManagers`, "items", {}, { pageSize: "maxResults" }),
      listAll("compute", `compute/v1/${P}/global/firewalls`, "items", {}, { pageSize: "maxResults" })
    ]);
    const things = services.map((one) => runThing(one, firewalls));
    const templates = new Map((groups.length > 0 ? await templatesOf() : []).map((template) => [template.name, template]));
    for (const group of groups) things.push(await groupThing(group, templates.get(last(group.instanceTemplate)), firewalls));
    return things;
  }

  /**
   * One service, read alone as servicesNow reads it (its connections, which only the plan reads, left out), or null
   * once it is gone: what a step about that one service reads, whatever else the project holds.
   */
  async function serviceOf(id) {
    if (kindOf(id) === "run") {
      const one = await orNull(() => run("GET", id));
      return one ? runThing(one, []) : null;
    }
    const group = await orNull(() => compute("GET", `regions/${region}/instanceGroupManagers/${last(id)}`));
    if (!group) return null;
    return groupThing(group, await orNull(() => compute("GET", `regions/${region}/instanceTemplates/${last(group.instanceTemplate)}`)), []);
  }

  /**
   * A service a step changes, read alone, or null once it is gone; refused when it isn't this deployment's (resources.js
   * isOwn), before anything of it, or of the parts named from it, is changed.
   */
  async function ownService(id) {
    const thing = await serviceOf(id);
    if (thing && !isOwn(thing.labels)) throw notOurs(thing.name);
    return thing;
  }

  /** The same, for a step that needs the service there. */
  async function presentService(id) {
    const thing = await ownService(id);
    if (!thing) throw failed(`${last(id)} is gone at Google Cloud.`, "service_missing");
    return thing;
  }

  /** A service's refresh as the engine reads it, from what Cloud Run or the group reports now. */
  async function readRefresh(id, refreshId) {
    const kind = String(refreshId).split(":")[0];
    const thing = await serviceOf(id);
    if (!thing) return { kind, state: "failed", error: { message: "the service is gone at Google Cloud." } };
    if (thing.refresh) return { kind, state: thing.refresh.state };
    if (thing.lastError) return { kind, state: "failed", error: thing.lastError };
    return { kind, state: "succeeded" };
  }

  // --- Who may call an internal Cloud Run service ---------------------------------------------------------------------

  /** A Cloud Run service's invoker role given to, or taken from, an account. */
  async function shareInvoker(id, email, grant) {
    const policy = await run("GET", `${id}:getIamPolicy`);
    const member = `serviceAccount:${email}`;
    const bindings = (policy.bindings ?? []).map((binding) => ({ ...binding, members: [...(binding.members ?? [])] }));
    let invokers = bindings.find((binding) => binding.role === INVOKER && !binding.condition);
    if (grant === Boolean(invokers?.members.includes(member))) return;
    if (!invokers) bindings.push(invokers = { role: INVOKER, members: [] });
    invokers.members = grant ? [...invokers.members, member] : invokers.members.filter((one) => one !== member);
    await run("POST", `${id}:setIamPolicy`, {
      body: { policy: { bindings: bindings.filter((binding) => binding.members.length > 0), ...(policy.etag ? { etag: policy.etag } : {}) } }
    });
  }

  /** The connections a service's Reaches rule names now. */
  async function reachesNow(name) {
    const rule = await orNull(() => compute("GET", `global/firewalls/${name}-reaches`));
    return rule ? connectionsOf(name, [rule]) : [];
  }

  /**
   * The invoker role of each Cloud Run service `name` reaches given to its account, and taken back from each it reached
   * `before` and no longer does: a service calls an internal Cloud Run service only while its Reaches names it. A target
   * not made yet is given its callers when it is (putInvokersOf); one that isn't this deployment's is refused.
   */
  async function putCallers(name, connections, before) {
    const email = emailOf(name);
    // A Cloud Run service of this project and region, by its id.
    const isRun = (to) => String(to ?? "").startsWith(ids.run(""));
    const reached = new Set(connections.map((one) => one.to).filter(isRun));
    for (const to of reached) {
      if (await ownService(to)) await shareInvoker(to, email, true);
    }
    for (const to of new Set(before.map((one) => one.to))) {
      if (!isRun(to) || reached.has(to)) continue;
      if (await ownService(to)) await shareInvoker(to, email, false);
    }
  }

  /** An internal Cloud Run service just made given its callers: the accounts of the services whose Reaches name it. */
  async function putInvokersOf(id) {
    const firewalls = await listAll("compute", `compute/v1/${P}/global/firewalls`, "items", {}, { pageSize: "maxResults" });
    for (const rule of firewalls) {
      if (!rule.name?.endsWith("-reaches")) continue;
      const caller = rule.name.slice(0, -"-reaches".length);
      if (connectionsOf(caller, [rule]).some((one) => one.to === id)) await shareInvoker(id, emailOf(caller), true);
    }
  }

  /**
   * Makes a service, labelled: its account, settings (Production's secrets as `secretRefs`' versions), the resources'
   * credentials, its rule, then Cloud Run or a group; an internal Cloud Run service its callers, and every Cloud Run
   * service it reaches its account as one.
   */
  async function createService({ name, exposure, size, instances, app, version, settings, secrets: values, secretRefs = [], domain, connections, labels }) {
    const image = await builtImage(app, version);
    const declaration = await declarationOf(app, version);
    await network();
    const written = googleLabels(labels);
    const email = await account(name, labels);
    const env = [...await settingsEnv(name, { settings, secrets: values, secretRefs }, written, email), ...await linksEnv(declaration.needs, labels, name, email)];
    const subnet = MACHINE_SIZES.has(size) ? null : await runSubnetFor(labels[LABEL.deployment]);
    const before = await reachesNow(name);
    await putReaches(name, connections, subnet);
    if (subnet) {
      const id = ids.run(name);
      if (!(await orNull(() => run("GET", id)))) {
        await orExisting(() => run("POST", `${P}/locations/${region}/services`, {
          query: { serviceId: name }, body: runBody({ labels: written, exposure, size, instances, image, env, email, healthPath: declaration.healthPath, subnet })
        }));
      }
      if (exposure === "public") await frontend(name, { domain });
      else await putInvokersOf(id);
      await putCallers(name, connections, before);
      return { id, refreshId: rolloutOf(version).id };
    }
    await projectRole("roles/logging.logWriter", email, true);
    await call("artifactregistry", "GET", `v1/${P}/locations/${region}/repositories/${REPOSITORY}`);
    await shareRegistry(email);
    const health = await ensureCompute(`global/healthChecks/${name}-health`, "global/healthChecks", {
      name: `${name}-health`, type: "HTTP", httpHealthCheck: { port: SERVICE_PORT, requestPath: declaration.healthPath }, checkIntervalSec: 10, timeoutSec: 5, description: DESCRIPTION
    });
    const template = await machineTemplate({ name, size, labels: written, exposure, version, image, env, email, declaration });
    const group = await ensureCompute(`regions/${region}/instanceGroupManagers/${name}`, `regions/${region}/instanceGroupManagers`, {
      name, baseInstanceName: name, instanceTemplate: template, targetSize: instances, namedPorts: [{ name: "http", port: SERVICE_PORT }],
      autoHealingPolicies: [{ healthCheck: health.selfLink, initialDelaySec: 600 }],
      updatePolicy: { type: "PROACTIVE", minimalAction: "REPLACE", maxSurge: { fixed: 3 }, maxUnavailable: { fixed: 0 } }, description: DESCRIPTION
    });
    if (exposure === "public") await frontend(name, { group: group.instanceGroup, domain, health: health.selfLink });
    else await internalFrontend(name, { group: group.instanceGroup, health: health.selfLink });
    await putCallers(name, connections, before);
    return { id: ids.group(name), refreshId: rolloutOf(version).id };
  }

  /**
   * Hands a service a new release: its image once built, the resources its release needs, and `values`, its own
   * settings and secrets (Production's as `values.secretRefs`' versions) in place of those it has, in the same rollout
   * (without them it keeps its own). `idempotencyKey`, its Deploy's, tells a build this release started and saw fail
   * from one an earlier Deploy did (releases.js). `{ version, refreshId }`.
   */
  async function releaseService(id, upload, { values = null, idempotencyKey = null } = {}) {
    const app = upload.declaration.name;
    const name = last(id);
    await presentService(id);
    if (kindOf(id) === "group") await assertHealthPath(name, upload.declaration.healthPath);
    const { version } = await uploadRelease(app, upload, { attempt: idempotencyKey });
    const image = await builtImage(app, version);
    const email = emailOf(name);
    if (kindOf(id) === "run") {
      const current = await run("GET", id);
      const links = await linksEnv(upload.declaration.needs, engineLabels(current.labels), name, email);
      const own = values ? await settingsEnv(name, values, current.labels, email) : null;
      await patchRun(id, (body) => {
        const container = body.template.containers[0];
        container.image = image;
        container.env = [...(own ?? (container.env ?? []).filter((entry) => !isLink(entry))), ...links];
        container.startupProbe = { httpGet: { path: upload.declaration.healthPath, port: SERVICE_PORT }, periodSeconds: 10, failureThreshold: 30 };
      });
      return { version, refreshId: rolloutOf(version).id };
    }
    const group = await compute("GET", `regions/${region}/instanceGroupManagers/${name}`);
    const { template } = await templateOf(group);
    const links = await linksEnv(upload.declaration.needs, engineLabels(template.properties.labels), name, email);
    const own = values ? await settingsEnv(name, values, ownLabels(template.properties.labels), email) : null;
    await changeGroup(id, (now) => ({ ...now, image, version, env: [...(own ?? now.env.filter((entry) => !isLink(entry))), ...links], release: upload.declaration }));
    return { version, refreshId: rolloutOf(version).id };
  }

  /** Replaces a service's own settings and secrets (Production's as `values.secretRefs`' versions), its resources' kept. */
  async function putSettings(id, values) {
    const name = last(id);
    await presentService(id);
    const email = emailOf(name);
    if (kindOf(id) === "run") {
      const current = await run("GET", id);
      const own = await settingsEnv(name, values, current.labels, email);
      await patchRun(id, (body) => {
        const container = body.template.containers[0];
        container.env = [...own, ...(container.env ?? []).filter(isLink)];
      });
      return "settings";
    }
    const group = await compute("GET", `regions/${region}/instanceGroupManagers/${name}`);
    const { template } = await templateOf(group);
    const own = await settingsEnv(name, values, ownLabels(template.properties.labels), email);
    await changeGroup(id, (now) => ({ ...now, env: [...own, ...now.env.filter(isLink)] }));
    return "settings";
  }

  /** Changes a service's size (a refresh), its count (the group resized, the Cloud Run service's scaling) or what it reaches. */
  async function changeService(id, change) {
    const name = last(id);
    const thing = await presentService(id);
    if (change.connections) {
      const before = await reachesNow(name);
      await putReaches(name, change.connections, kindOf(id) === "run" ? await runSubnetFor(thing.labels[LABEL.deployment]) : null);
      await putCallers(name, change.connections, before);
    }
    if (change.size !== undefined) {
      const machine = MACHINE_SIZES.has(change.size);
      if (machine !== (kindOf(id) === "group")) {
        throw failed(`${name} now needs ${machine ? "whole machines of its own" : "no machine of its own"}, so it can't be resized in place: take the app offline, then deploy to production.`, "service_runs_elsewhere");
      }
      if (machine) await changeGroup(id, (now) => ({ ...now, size: change.size }));
      else {
        const shape = SHAPES.find((one) => one.name === change.size);
        await patchRun(id, (body) => {
          body.template.containers[0].resources = { ...body.template.containers[0].resources, limits: { cpu: String(shape.vcpus), memory: `${shape.memoryGib}Gi` } };
        });
      }
      return "size";
    }
    if (change.instances !== undefined) {
      if (kindOf(id) === "group") {
        await computeDone(await compute("POST", `regions/${region}/instanceGroupManagers/${name}/resize`, { query: { size: change.instances } }));
        return null;
      }
      await patchRun(id, (body) => {
        body.scaling = { minInstanceCount: change.instances, maxInstanceCount: change.instances };
      });
      return null;
    }
    return null;
  }

  /**
   * Deletes a service with its parts: its secrets and bucket keys, its load balancer pieces, rule and account; its
   * resources stay. The secrets go first, while the service still names its deployment: a delete tried again after a
   * failure past them, the service gone, finds none left.
   */
  async function deleteService(id) {
    const name = last(id);
    const kind = kindOf(id);
    const thing = await ownService(id);
    if (thing) {
      const written = googleLabels(thing.labels);
      for (const secret of await secretsOf(written)) await orNull(() => secrets("DELETE", `/${last(secret.name)}`));
      // The bucket keys its account held go with it: an account made again under its name is another, and its keys new.
      const keys = await listAll("secretmanager", `v1/${P}/secrets`, "secrets", {
        filter: `labels.${LABEL.deployment}=${written[LABEL.deployment]} AND labels.${CONSUMER_LABEL}=${name}`
      });
      for (const key of keys) await deleteBucketKey(key);
    }
    if (thing?.exposure === "public") await deleteFrontend(name);
    if (kind === "group") {
      await deleteCompute(`regions/${region}/forwardingRules/${name}-internal`);
      await deleteCompute(`regions/${region}/backendServices/${name}-internal`);
      await deleteCompute(`regions/${region}/instanceGroupManagers/${name}`);
      for (const template of (await templatesOf()).filter((one) => isTemplateOf(name, one))) {
        await deleteCompute(`regions/${region}/instanceTemplates/${template.name}`);
      }
      await deleteCompute(`global/healthChecks/${name}-health`);
      await projectRole("roles/logging.logWriter", emailOf(name), false);
    } else {
      await orNull(() => run("DELETE", id));
    }
    // The Cloud Run services it reached no longer take its account's calls.
    if (thing) await putCallers(name, [], await reachesNow(name));
    await putReaches(name, [], null);
    await orNull(() => call("iam", "DELETE", `v1/${P}/serviceAccounts/${emailOf(name)}`));
    return { removed: true };
  }

  /**
   * Every secret a Cloud Run service or a group's machines run now (the service's template, the group's current
   * template), whoever made them, with the versions each names (`used`): what a live Deploy's clean-up keeps; and the
   * accounts of the deployment's services, each with the secrets it runs (`accounts`): who keeps reading them.
   * @param {string} deploymentId
   * @returns {Promise<{ used: Map<string, Set<string>>, accounts: Map<string, Set<string>> }>} versions by secret id; secret ids by account
   */
  async function secretsInUse(deploymentId) {
    const [services, groups] = await Promise.all([
      listAll("run", `v2/${P}/locations/${region}/services`, "services"),
      listAll("compute", `compute/v1/${P}/regions/${region}/instanceGroupManagers`, "items", {}, { pageSize: "maxResults" })
    ]);
    const templates = new Map((groups.length > 0 ? await templatesOf() : []).map((template) => [template.name, template]));
    const runs = [
      ...services.map((one) => ({ labels: one.labels, email: one.template?.serviceAccount, env: (one.template?.containers ?? []).flatMap((container) => container.env ?? []) })),
      ...groups.map((group) => templates.get(last(group.instanceTemplate))).filter(Boolean)
        .map((template) => ({ labels: template.properties?.labels, email: template.properties?.serviceAccounts?.[0]?.email, env: readTemplate(template).env }))
    ];
    const used = new Map();
    const accounts = new Map();
    for (const { labels, email, env } of runs) {
      const refs = env.map((entry) => entry.valueSource?.secretKeyRef).filter(Boolean);
      for (const ref of refs) used.set(last(ref.secret), (used.get(last(ref.secret)) ?? new Set()).add(String(ref.version ?? "latest")));
      if (email && labels?.[LABEL.deployment] === deploymentId) accounts.set(email, new Set([...(accounts.get(email) ?? []), ...refs.map((ref) => last(ref.secret))]));
    }
    return { used, accounts };
  }

  return { servicesNow, readRefresh, createService, releaseService, putSettings, changeService, deleteService, secretsInUse };
}

export { createGoogleServices };
